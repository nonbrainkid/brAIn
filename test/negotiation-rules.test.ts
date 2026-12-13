import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { acceptDraft, amountInText, amountsInText, counterOffer, counterText, decideOnReply, detectSupplierLanguage, dueAction,
  effectiveCeiling, followUpText, inclusiveNote, inQuietHours, isStopNegotiationsText, mandatePayloadSchema, maxRounds, newSupplier,
  parseKzt, parseMandateText, supplierMoney, type MandatePayload, type NegotiationSupplier } from '../src/negotiation-rules.js';
import type { ExtractedTerms } from '../src/supplier-email-reply.js';

const briefId = '59ee5077-d596-4dc9-b0aa-7486b49235e7';
const brief = { start: '2026-12-20T09:00:00.000Z', end: '2026-12-20T11:00:00.000Z', timezone: 'Asia/Almaty' };
const now = new Date('2026-12-08T05:00:00.000Z');
const supplier = (overrides: Partial<NegotiationSupplier> = {}): NegotiationSupplier => ({
  ...newSupplier({ leadId: 'studio-a', leadName: 'Studio A', to: 'hello@studio-a.example', language: 'ru' }), state: 'awaiting',
  lastSentAt: now.toISOString(), ...overrides });
const mandate = (overrides: Partial<MandatePayload> = {}): MandatePayload => mandatePayloadSchema.parse({
  briefVersion: 1, briefTitle: 'Митап', role: 'photographer', channel: 'gmail', ceilingKzt: 150_000, totalBudgetKzt: 200_000, floorKzt: null,
  counterPercent: null, followUpHours: 24, language: 'ru',
  mustHave: { taxesIncluded: false, travelIncluded: false, maxDepositPercent: null, notes: null }, suppliers: [supplier()], ...overrides });
const terms = (overrides: Partial<ExtractedTerms> = {}): ExtractedTerms => ({ amountKzt: 160_000, depositKzt: null, coverageMinutes: 120,
  taxes: 'included', travel: 'included', scope: 'matches', expiresOn: null, deliverables: '100 фото', cancellation: null, ...overrides });
const decide = (text: string, extracted: ExtractedTerms | null, payload = mandate(), current = supplier(), injection = false) =>
  decideOnReply({ mandate: payload, supplier: current, terms: extracted, text, injection, brief, now });

test('the mandate text is parsed line by line, with or without colons, in Russian and English', () => {
  const parsed = parseMandateText(` ${briefId}\nstudio-a hello@Studio-A.example\nstudio-b\nпотолок: 150 000 ₸\nобщий бюджет 180000\n`
    + 'минимум: 90000\nуступка: 10%\nсрок: 2026-12-14 18:00\nнапомнить через: 12 ч\nналоги: включены\nвыезд: да\nпредоплата: 30%\n'
    + 'обязательно: 100 обработанных фото\nязык: казахский');
  assert.ok(parsed.ok);
  assert.deepEqual(parsed.draft.suppliers, [{ leadId: 'studio-a', to: 'hello@studio-a.example' }, { leadId: 'studio-b', to: null }]);
  assert.equal(parsed.draft.ceilingKzt, 150_000);
  assert.equal(parsed.draft.totalBudgetKzt, 180_000);
  assert.equal(parsed.draft.floorKzt, 90_000);
  assert.equal(parsed.draft.counterPercent, 10);
  assert.equal(parsed.draft.deadlineLocal, '2026-12-14T18:00');
  assert.equal(parsed.draft.followUpHours, 12);
  assert.equal(parsed.draft.language, 'kk');
  assert.deepEqual(parsed.draft.mustHave, { taxesIncluded: true, travelIncluded: true, maxDepositPercent: 30, notes: '100 обработанных фото' });
  const english = parseMandateText(`${briefId} studio-a a@b.example, studio-b c@d.example\nceiling 120000\ndeadline: 2026-12-14`);
  assert.ok(english.ok);
  assert.equal(english.draft.suppliers.length, 2);
  assert.equal(english.draft.deadlineLocal, '2026-12-14T23:59');
  const spelled = parseMandateText(`${briefId}\nstudio-a a@b.example\nналоги: включён\nвыезд: включена`);
  assert.ok(spelled.ok);
  assert.equal(spelled.draft.mustHave.taxesIncluded && spelled.draft.mustHave.travelIncluded, true);
});

test('the mandate text rejects contacts in notes, other channels, bad amounts and duplicates', () => {
  const error = (text: string) => { const parsed = parseMandateText(text); return parsed.ok ? 'ok' : parsed.error; };
  assert.equal(error('not-a-uuid'), 'usage');
  assert.equal(error(`${briefId}\nпотолок: 150000`), 'supplier');
  assert.equal(error(`${briefId}\nstudio-a not-an-address`), 'address');
  assert.equal(error(`${briefId}\nstudio-a a@b.example\nstudio-a c@d.example`), 'duplicate');
  assert.equal(error(`${briefId}\nstudio-a a@b.example\nпотолок: сто тысяч`), 'amount');
  assert.equal(error(`${briefId}\nstudio-a a@b.example\nуступка: 80`), 'percent');
  assert.equal(error(`${briefId}\nstudio-a a@b.example\nканал: telegram`), 'channel');
  assert.equal(error(`${briefId}\nstudio-a a@b.example\nканал: whatsapp`), 'channel');
  assert.equal(error(`${briefId}\nstudio-a a@b.example\nканал: gmail`), 'ok');
  assert.equal(error(`${briefId}\nstudio-a a@b.example\nобязательно: звоните +7 701 123 45 67`), 'notes');
  assert.equal(error(`${briefId}\nstudio-a a@b.example\nобязательно: пишите на me@example.org`), 'notes');
  assert.equal(error(`${briefId}\nstudio-a a@b.example\nнапомнить через: 1`), 'hours');
  assert.equal(error(`${briefId}\n${['a', 'b', 'c', 'd', 'e', 'f'].map((id) => `${id} ${id}@x.example`).join('\n')}`), 'too_many');
  assert.equal(parseKzt('150.000'), 150_000);
  assert.equal(parseKzt('150 000 тг'), 150_000);
  assert.equal(parseKzt('15 00'), null);
});

test('counter-offers are never above the ceiling, never below the floor and always below the supplier price', () => {
  const plain = mandate();
  assert.equal(counterOffer(plain, 160_000, 1), 150_000, 'without a step the counter is the ceiling');
  assert.equal(counterOffer(plain, 150_000, 1), null, 'a price at the ceiling needs no counter');
  assert.equal(counterOffer(mandate({ counterPercent: 10 }), 160_000, 1), 144_000);
  assert.equal(counterOffer(mandate({ counterPercent: 10 }), 160_000, 2), 150_000, 'the last round offers the ceiling');
  assert.equal(counterOffer(mandate({ counterPercent: 10, floorKzt: 145_500 }), 160_000, 1), 145_500, 'never below the floor');
  assert.equal(counterOffer(mandate({ counterPercent: 10 }), 300_000, 1), 150_000, 'a big discount is still capped by the ceiling');
  assert.equal(counterOffer(mandate({ ceilingKzt: 150_000, totalBudgetKzt: 120_000 }), 160_000, 1), 120_000, 'the total budget caps too');
  assert.equal(counterOffer(plain, 160_000, 3), null, 'no third round');
  assert.equal(counterOffer(plain, 160_000, 0), null);
  // Property check over many combinations.
  for (let quote = 1_000; quote <= 400_000; quote += 7_919) {
    for (const percent of [null, 1, 5, 17, 50]) {
      for (const floor of [null, 1, 60_000, 100_000, 150_000]) {
        for (const round of [1, 2]) {
          const payload = { ceilingKzt: 150_000, totalBudgetKzt: 170_000, floorKzt: floor, counterPercent: percent };
          const counter = counterOffer(payload, quote, round);
          if (counter === null) continue;
          assert.ok(counter <= effectiveCeiling(payload), `ceiling ${quote} ${percent} ${floor}`);
          assert.ok(counter >= (floor ?? 1), `floor ${quote} ${percent} ${floor}`);
          assert.ok(counter < quote, `below quote ${quote}`);
        }
      }
    }
  }
});

test('reply decisions: fits, counter, over after the rounds, and asking instead of guessing', () => {
  assert.deepEqual(decide('Цена 140 000 тг, всё включено', terms({ amountKzt: 140_000 })),
    { kind: 'fits', amountKzt: 140_000, unknowns: ['deposit', 'expiry', 'cancellation'] });
  assert.deepEqual(decide('Наша цена 160000 тенге', terms()), { kind: 'counter', amountKzt: 150_000, round: 1, quoteKzt: 160_000 });
  assert.deepEqual(decide('Наша цена 160000 тенге', terms(), mandate(), supplier({ rounds: maxRounds })), { kind: 'over', quoteKzt: 160_000 });
  assert.deepEqual(decide('Наша цена 160000 тенге', terms(), mandate(), supplier(), true), { kind: 'injection' });
  assert.deepEqual(decide('Здравствуйте, обсудим', null), { kind: 'ask', reason: 'no_terms' });
  assert.deepEqual(decide('Цена договорная', terms({ amountKzt: null })), { kind: 'ask', reason: 'no_price' });
  // The model said 100 000 but the supplier never wrote that number: the extraction is not trusted.
  assert.deepEqual(decide('Цена 160 000 тг', terms({ amountKzt: 100_000 })), { kind: 'ask', reason: 'price_unverified' });
  assert.deepEqual(decide('Цена 140 000 тг, но в Астане', terms({ amountKzt: 140_000, scope: 'differs' })), { kind: 'ask', reason: 'scope' });
  assert.deepEqual(decide('Цена 140 000 тг за час', terms({ amountKzt: 140_000, coverageMinutes: 60 })), { kind: 'ask', reason: 'coverage' });
  assert.deepEqual(decide('Цена 140 000 тг до 1 декабря', terms({ amountKzt: 140_000, expiresOn: '2026-12-01' })), { kind: 'ask', reason: 'expired' });
  const strict = mandate({ mustHave: { taxesIncluded: true, travelIncluded: true, maxDepositPercent: 30, notes: null } });
  assert.deepEqual(decide('Цена 140 000 тг без налогов', terms({ amountKzt: 140_000, taxes: 'excluded' }), strict), { kind: 'ask', reason: 'taxes' });
  assert.deepEqual(decide('Цена 140 000 тг, выезд отдельно', terms({ amountKzt: 140_000, travel: 'excluded' }), strict), { kind: 'ask', reason: 'travel' });
  assert.deepEqual(decide('Цена 140 000 тг, предоплата 70 000', terms({ amountKzt: 140_000, depositKzt: 70_000 }), strict), { kind: 'ask', reason: 'deposit' });
  assert.deepEqual(decide('Цена 140 000 тг, предоплата 30%', terms({ amountKzt: 140_000, depositKzt: 42_000 }), strict).kind, 'fits');
  assert.deepEqual(decide('Цена 140 000 тг, предоплата половина', terms({ amountKzt: 140_000, depositKzt: 42_000 }), strict),
    { kind: 'ask', reason: 'deposit_unverified' });
  assert.deepEqual(decide('Цена 140 000 тг', terms({ amountKzt: 140_000, taxes: 'unknown' }), strict),
    { kind: 'fits', amountKzt: 140_000, unknowns: ['taxes', 'deposit', 'expiry', 'cancellation'] });
  assert.deepEqual(decide('Наша цена 160000', terms(), mandate({ floorKzt: 150_000, ceilingKzt: 150_000 })).kind, 'counter');
  assert.deepEqual(decide('Цена 160000', terms(), mandate(), supplier({ replies: 6 })), { kind: 'ask', reason: 'replies' });
});

test('amounts are recognised in the ways people write them, and only those', () => {
  for (const [text, amount] of [['150 000 тг', 150_000], ['150.000 тенге', 150_000], ['150,000 KZT', 150_000], ['150000', 150_000],
    ['150к', 150_000], ['150 тыс. тенге', 150_000], ['1,5 млн', 1_500_000], ['150 000 ₸', 150_000], ['Цена: 85000.00', 85_000]] as const) {
    assert.ok(amountInText(text, amount), text);
  }
  assert.ok(!amountInText('Звоните +7 701 123 45 67', 7_701_123));
  assert.ok(!amountInText('10.12.2026', 10_122_026));
  assert.ok(!amountsInText('1,5').has(2));
});

test('follow-ups wait the configured hours, stop after two and never stack on a pending send', () => {
  const payload = mandate();
  assert.deepEqual(dueAction(payload, supplier({ state: 'pending', lastSentAt: null }), now), { kind: 'request' });
  assert.equal(dueAction(payload, supplier(), new Date(now.getTime() + 23 * 3_600_000)), null);
  assert.deepEqual(dueAction(payload, supplier(), new Date(now.getTime() + 24 * 3_600_000)), { kind: 'followup' });
  assert.deepEqual(dueAction(payload, supplier({ followUps: 2 }), new Date(now.getTime() + 24 * 3_600_000)), { kind: 'no_reply' });
  assert.equal(dueAction(payload, supplier({ lastReplyAt: new Date(now.getTime() + 1_000).toISOString() }), new Date(now.getTime() + 48 * 3_600_000)), null);
  assert.equal(dueAction(payload, supplier({ state: 'pending', pendingSend: { requestId: randomUUID(), kind: 'request' } }), now), null);
  assert.deepEqual(dueAction(payload, supplier({ state: 'counter_planned', plannedCounterKzt: 150_000, lastQuoteKzt: 160_000 }), now),
    { kind: 'counter', amountKzt: 150_000 });
  // A planned counter that no longer fits the mandate (above the ceiling, rounds used up) is never sent.
  assert.deepEqual(dueAction(payload, supplier({ state: 'counter_planned', plannedCounterKzt: 155_000, lastQuoteKzt: 160_000 }), now),
    { kind: 'invalid_counter' });
  assert.deepEqual(dueAction(payload, supplier({ state: 'counter_planned', plannedCounterKzt: 150_000, rounds: 2 }), now), { kind: 'invalid_counter' });
  assert.equal(dueAction(payload, supplier({ state: 'needs_user' }), new Date(now.getTime() + 72 * 3_600_000)), null);
});

test('quiet hours are 21:00–09:00 in the event timezone', () => {
  assert.equal(inQuietHours(new Date('2026-12-08T05:00:00Z'), 'Asia/Almaty'), false, '10:00');
  assert.equal(inQuietHours(new Date('2026-12-08T03:59:00Z'), 'Asia/Almaty'), true, '08:59');
  assert.equal(inQuietHours(new Date('2026-12-08T16:00:00Z'), 'Asia/Almaty'), true, '21:00');
  assert.equal(inQuietHours(new Date('2026-12-08T15:59:00Z'), 'Asia/Almaty'), false, '20:59');
});

test('the supplier language is taken from their own words, not from forwarded headers', () => {
  assert.equal(detectSupplierLanguage('From: a@b.example\nSubject: Re: Quote\n\nСәлеметсіз бе! Бағасы 160 000 теңге, қосымша төлем жоқ.'), 'kk');
  assert.equal(detectSupplierLanguage('From: a@b.example\nSubject: Re: Quote request\n\nДобрый день! Стоимость 160 000 тенге.'), 'ru');
  assert.equal(detectSupplierLanguage('Тема: Запрос\n\nHello, our price is 160,000 KZT.'), 'en');
  assert.equal(detectSupplierLanguage('160000'), null);
});

test('drafted wording is accepted only with the exact amount and no payment, contact, commitment or other number', () => {
  for (const language of ['ru', 'kk', 'en'] as const) {
    for (const final of [false, true]) {
      const template = counterText(language, 150_000, final, inclusiveNote({ taxesIncluded: true, travelIncluded: true }, language));
      assert.equal(acceptDraft(template, { language, amountKzt: 150_000 }), template, `${language} template passes`);
    }
    assert.ok(!/\d/u.test(followUpText(language, 'DATE').replace('DATE', '')), 'follow-ups carry no numbers of their own');
  }
  const ok = 'Здравствуйте! Спасибо за предложение. Наш бюджет на эту работу — 150 000 ₸. Получится ли у вас выполнить её за эту сумму?';
  assert.equal(acceptDraft(ok, { language: 'ru', amountKzt: 150_000 }), ok);
  assert.equal(acceptDraft({ body: ok }, { language: 'ru', amountKzt: 150_000 }), null, 'only a string');
  assert.equal(acceptDraft(ok.replace('150 000', '160 000'), { language: 'ru', amountKzt: 150_000 }), null, 'another amount');
  assert.equal(acceptDraft(`${ok} Ответьте до 15 декабря.`, { language: 'ru', amountKzt: 150_000 }), null, 'another number');
  assert.equal(acceptDraft(`${ok} Предоплату переведём сразу.`, { language: 'ru', amountKzt: 150_000 }), null, 'payment');
  assert.equal(acceptDraft(`${ok} Подтверждаем бронь.`, { language: 'ru', amountKzt: 150_000 }), null, 'commitment');
  assert.equal(acceptDraft(`${ok} Пишите на a@b.example`, { language: 'ru', amountKzt: 150_000 }), null, 'address');
  assert.equal(acceptDraft(`${ok} https://x.example`, { language: 'ru', amountKzt: 150_000 }), null, 'link');
  assert.equal(acceptDraft(ok, { language: 'en', amountKzt: 150_000 }), null, 'wrong language');
  assert.equal(acceptDraft('Hello! Our budget is 150,000 ₸. We accept your terms.', { language: 'en', amountKzt: 150_000 }), null);
  assert.equal(acceptDraft(`${ok}\u202e`, { language: 'ru', amountKzt: 150_000 }), null, 'bidi control');
  assert.equal(supplierMoney(150_000, 'en'), '150,000 ₸');
});

test('only an exact stop phrase stops negotiations', () => {
  for (const text of ['стоп переговоры', 'Стоп переговоры!', 'останови все переговоры', 'stop negotiations', 'Stop all negotiations.',
    'келіссөзді тоқтат', 'стоп автопереговоры']) assert.ok(isStopNegotiationsText(text), text);
  for (const text of ['стоп', 'переговоры с инвестором в пятницу', 'запиши: стоп переговоры с фондом до понедельника', 'stop']) {
    assert.ok(!isStopNegotiationsText(text), text);
  }
});
