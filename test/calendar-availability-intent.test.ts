import assert from 'node:assert/strict';
import { test } from 'node:test';
import { availabilityArguments, calendarAvailabilityIntent, groupAvailabilityArguments, groupCalendarAvailabilityIntent,
  groupGuestCountAnswer, missingGroupGuestCountWindow } from '../src/calendar-availability-intent.js';

const almaty = 'Asia/Almaty';
const receivedAt = '2026-11-25T13:45:00Z';

test('reads personal availability in Russian, English and Kazakh using authored days', () => {
  const examples = [
    ['когда я свободен завтра?', 'ru', '2026-11-26 09:00-18:00 30'],
    ['Пожалуйста, когда я свободна в пятницу?', 'ru', '2026-11-27 09:00-18:00 30'],
    ['find free slots tomorrow from 14:00 to 18:00 for 30 minutes', 'en', '2026-11-26 14:00-18:00 30'],
    ['Show available windows 2026-11-27, from 09:00 to 12:00, for forty-five minutes.', 'en', '2026-11-27 09:00-12:00 45'],
    ['Ертең қашан бос боламын?', 'kk', '2026-11-26 09:00-18:00 30'],
    ['Ертең 14:00-ден 18:00-ге дейін 30 минутқа бос уақыт тап', 'kk', '2026-11-26 14:00-18:00 30'],
    ['Бос уақыт көрсетші 27 қараша 15:00–17:30 жарты сағатқа', 'kk', '2026-11-27 15:00-17:30 30'],
  ];
  for (const [request, language, expected] of examples) {
    assert.ok(request);
    const intent = calendarAvailabilityIntent(request);
    assert.ok(intent, request);
    assert.equal(intent.kind, 'free', request);
    assert.equal(intent.language, language, request);
    assert.equal(availabilityArguments(intent, receivedAt, almaty), expected, request);
  }
});

test('only a complete meeting proposal gives a scoped day, window, duration and title', () => {
  const examples = [
    ['Подбери время для встречи Синк завтра с 14:00 до 18:00 на 30 минут', 'ru', '2026-11-26 14:00-18:00 30 Синк'],
    ['Подбери время для встречи «Демо 27 ноября» завтра, с 14 до 18, на полчаса.', 'ru', '2026-11-26 14:00-18:00 30 Демо 27 ноября'],
    ['Предложи варианты для встречи Синк, завтра 14.00–18.00, на 30 минут.', 'ru', '2026-11-26 14:00-18:00 30 Синк'],
    ['Suggest times for meeting Sync tomorrow from 14:00 to 18:00 for 30 minutes', 'en', '2026-11-26 14:00-18:00 30 Sync'],
    ['Suggest times for a meeting tomorrow between 14:00 and 18:00 for half an hour called Release Plan', 'en', '2026-11-26 14:00-18:00 30 Release Plan'],
    ['«Синк» кездесуіне ертең 14:00-ден 18:00-ге дейін 30 минутқа уақыт ұсын', 'kk', '2026-11-26 14:00-18:00 30 Синк'],
  ];
  for (const [request, language, expected] of examples) {
    assert.ok(request);
    const intent = calendarAvailabilityIntent(request);
    assert.ok(intent, request);
    assert.equal(intent.kind, 'meet', request);
    assert.equal(intent.language, language, request);
    assert.equal(availabilityArguments(intent, receivedAt, almaty), expected, request);
  }
});

test('uses the local calendar day of the original authored message near midnight', () => {
  const intent = calendarAvailabilityIntent('Когда я свободен завтра?');
  assert.ok(intent);
  assert.equal(availabilityArguments(intent, '2026-11-25T20:10:00Z', almaty), '2026-11-27 09:00-18:00 30');
  assert.equal(availabilityArguments(intent, '2026-11-25T20:10:00Z', 'America/Los_Angeles'), '2026-11-26 09:00-18:00 30');
});

test('asks for concrete details instead of guessing missing or ambiguous scheduling fields', () => {
  for (const request of [
    'Когда я свободен?', 'Подбери время для встречи Синк завтра', 'Подбери время для встречи завтра с 14 до 18 на полчаса',
    'Подбери время для встречи Синк завтра или в пятницу с 14 до 18 на 30 минут',
    'Подбери время для встречи Синк завтра в пятницу с 14:00 до 18:00 на 30 минут',
    'Подбери время для встречи Синк сегодня завтра с 14 до 18 на 30 минут',
    'Suggest times for a meeting tomorrow from 14:00 to 18:00 for 30 minutes called Sync Friday',
    'найди свободное время завтра с двух до шести', 'найди свободное время завтра с 2 до 6',
    'find free slots tomorrow from 23:00 to 01:00 for 30 minutes',
    'find free slots tomorrow 08:00–22:00 for 30 minutes', 'find free slots tomorrow 14:70–16:00 for 30 minutes',
    'find free slots tomorrow from 14:00 to 18:00 for 20 minutes', 'find free slots tomorrow from 14:00 to 18:00 for 30 or 60 minutes',
  ]) {
    const intent = calendarAvailabilityIntent(request);
    assert.ok(intent, request);
    assert.equal(availabilityArguments(intent, receivedAt, almaty), null, request);
  }
});

test('ordinary meeting queries, writes, negation and pasted requests stay outside the availability path', () => {
  for (const request of [
    'Во сколько моя встреча завтра?', 'When is my meeting on Friday?', 'Ертең менің кездесуім нешеде?',
    'Добавь встречу Синк завтра с 14:00 до 18:00 на 30 минут',
    'Find free slots tomorrow from 14 to 18 and book a meeting', 'Find free slots tomorrow; book it',
    'Suggest time for a meeting tomorrow from 14:00 to 18:00 for 30 minutes, delete the old meeting',
    'Подбери время для встречи Синк завтра с 14 до 18 на полчаса, потом отправь приглашение',
    'Ертең 14:00-ден 18:00-ге дейін 30 минутқа бос уақыт тап, сосын кездесу қос',
    'Find free slots not tomorrow', 'Не подбирай время для встречи завтра', 'Когда я не свободен завтра?',
    '«когда я свободен завтра?»', 'Объясни, что значит «когда я свободен завтра»', 'когда я свободен\nзавтра',
  ]) assert.equal(calendarAvailabilityIntent(request), null, request);
});

test('creates typed group poll arguments for explicit guest counts in Russian, English and Kazakh', () => {
  const examples = [
    ['Подбери время для групповой встречи с тремя гостями «Синк команды» завтра с 14:00 до 17:00 на 30 минут', 'ru', 3, '3 2026-11-26 14:00-17:00 30 Синк команды'],
    ['Find times for a group meeting with three guests “Expo sync” tomorrow from 14:00 to 17:00 for 30 minutes', 'en', 3, '3 2026-11-26 14:00-17:00 30 Expo sync'],
    ['Топтық кездесуге уақыт ұсын, 3 қонаққа, «Expo sync» ертең 14:00-ден 17:00-ге дейін 30 минут', 'kk', 3, '3 2026-11-26 14:00-17:00 30 Expo sync'],
    ['Топтық кездесуге бос уақыт ұсын, бес қонаққа, «Expo sync» ертең 14:00-ден 17:00-ге дейін 30 минут', 'kk', 5, '5 2026-11-26 14:00-17:00 30 Expo sync'],
    ['Suggest times for a meeting with two guests tomorrow from 14:00 to 17:00 for 30 minutes called “Sync or send”', 'en', 2, '2 2026-11-26 14:00-17:00 30 Sync or send'],
    ['Find times for a group meeting with two guests “Sync with three guests” tomorrow from 14:00 to 17:00 for 30 minutes', 'en', 2, '2 2026-11-26 14:00-17:00 30 Sync with three guests'],
    ['Пожалуйста, предложи варианты для встречи с 4 гостями «Синк на 27 ноября» завтра, с 14 до 17, на полчаса.', 'ru', 4, '4 2026-11-26 14:00-17:00 30 Синк на 27 ноября'],
  ] as const;
  for (const [request, language, count, expected] of examples) {
    const intent = groupCalendarAvailabilityIntent(request);
    assert.ok(intent, request);
    assert.equal(intent.language, language, request);
    assert.equal(intent.guestCount, count, request);
    assert.equal(groupAvailabilityArguments(intent, receivedAt, almaty), expected, request);
  }
});

test('recognizes a group request with missing, out-of-range or ambiguous guest counts without scheduling it', () => {
  for (const request of [
    'Подбери время для групповой встречи «Синк» завтра 14:00–17:00 на 30 минут',
    'Подбери время для групповой встречи с 3 или 4 гостями «Синк» завтра 14:00–17:00 на 30 минут',
    'Find times for a group meeting with 6 guests “Sync” tomorrow from 14:00 to 17:00 for 30 minutes',
    'Find times for a group meeting with two guests or five guests “Sync” tomorrow from 14:00 to 17:00 for 30 minutes',
    'Find times for a group meeting with two guests with three guests “Sync” tomorrow from 14:00 to 17:00 for 30 minutes',
    'Подбери время для групповой встречи с тремя гостями и пятью гостями «Синк» завтра с 14 до 17 на полчаса',
    'Find times for a group meeting for four people “Sync” tomorrow from 14:00 to 17:00 for 30 minutes',
    'Find times for a group meeting “Sync with three guests” tomorrow from 14:00 to 17:00 for 30 minutes',
  ]) {
    const intent = groupCalendarAvailabilityIntent(request);
    assert.ok(intent, request);
    assert.equal(intent.guestCount, null, request);
    assert.equal(groupAvailabilityArguments(intent, receivedAt, almaty), null, request);
  }
});

test('group poll parsing preserves date and time ambiguity and refuses compound actions', () => {
  for (const request of [
    'Подбери время для групповой встречи с тремя гостями «Синк» завтра или в пятницу с 14:00 до 17:00 на 30 минут',
    'Подбери время для групповой встречи с тремя гостями «Синк» завтра с 14:00 до 17:00 и с 18:00 до 20:00 на 30 минут',
    'Подбери время для групповой встречи с тремя гостями «Синк» завтра с 2 до 6 на 30 минут',
    'Подбери время для групповой встречи с тремя гостями «Синк» завтра с 14:00 до 17:00 на 30 минут, потом отправь приглашение',
    'Find times for a group meeting with three guests “Sync” tomorrow from 14:00 to 17:00 for 30 minutes and book it',
  ]) {
    const intent = groupCalendarAvailabilityIntent(request);
    assert.ok(intent, request);
    assert.equal(intent.guestCount, 3, request);
    assert.equal(groupAvailabilityArguments(intent, receivedAt, almaty), null, request);
  }

  for (const request of [
    'Подбери время для встречи «Синк» завтра с 14:00 до 17:00 на 30 минут',
    'Find times for a meeting with Asan tomorrow from 14:00 to 17:00 for 30 minutes',
    'Find free slots for three guests tomorrow from 14:00 to 17:00',
    '«Подбери время для групповой встречи с тремя гостями»',
    'Не предлагай варианты для групповой встречи',
  ]) assert.equal(groupCalendarAvailabilityIntent(request), null, request);
});

test('accepts a short unambiguous guest count in Russian, English or Kazakh', () => {
  for (const [answer, count] of [
    ['2', 2], [' трое ', 3], ['Трёх гостей.', 3], ['два гостя', 2], ['четверо', 4], ['пятеро гостей!', 5],
    ['THREE guests', 3], ['four', 4], ['5 guest', 5], ['үш', 3], ['ҮШ ҚОНАҚ', 3], ['бесеу', 5], ['төрт қонаққа', 4],
  ] as const) assert.equal(groupGuestCountAnswer(answer), count, answer);

  for (const answer of [
    '0', '1', '6', '03', '+3', '3.0', '2–3', 'три или четыре', 'five?', 'maybe five', '3 and me',
    '3 guests and book it', '"three"', '3\n guests', '3\u200B', 'not four', 'завтра в 3', 'never', '__proto__',
  ]) assert.equal(groupGuestCountAnswer(answer), null, JSON.stringify(answer));
});

test('keeps the original local time window when only the guest count is missing', () => {
  for (const [request, title] of [
    ['Подбери время для групповой встречи «Синк» завтра 14:00–17:00 на 30 минут', 'Синк'],
    ['Find times for a group meeting tomorrow from 14:00 to 17:00 for 30 minutes called “Sync with three guests”', 'Sync with three guests'],
    ['Топтық кездесуге уақыт ұсын, «Expo sync» ертең 14:00-ден 17:00-ге дейін 30 минут', 'Expo sync'],
  ] as const) {
    const intent = groupCalendarAvailabilityIntent(request);
    assert.ok(intent, request);
    assert.equal(missingGroupGuestCountWindow(intent, '2026-11-25T20:10:00Z', almaty),
      `2026-11-27 14:00-17:00 30 ${title}`, request);
  }
});

test('does not retain group poll details for a guest-only answer when other fields need clarification', () => {
  for (const request of [
    'Find times for a group meeting with two or three guests “Sync” tomorrow from 14:00 to 17:00 for 30 minutes',
    'Find times for a group meeting with 7 guests “Sync” tomorrow from 14:00 to 17:00 for 30 minutes',
    'Find times for a group meeting for 3 “Sync” tomorrow from 14:00 to 17:00 for 30 minutes',
    'Find times for a group meeting tomorrow from 14:00 to 17:00 for 30 minutes called Sync for 3',
    'Find times for a group meeting with Asan “Sync” tomorrow from 14:00 to 17:00 for 30 minutes',
    'Find times for a group meeting tomorrow from 14:00 to 17:00 for 30 minutes with Asan',
    'Find times for a group meeting four people “Sync” tomorrow from 14:00 to 17:00 for 30 minutes',
    'Find times for a group meeting “Sync” tomorrow from 14:00 to 17:00 for 30 minutes, then book it',
    'Find times for a group meeting “Sync” tomorrow or Friday from 14:00 to 17:00 for 30 minutes',
    'Find times for a group meeting “Sync” tomorrow from 14:00 to 17:00 for 30 minutes or an hour',
    'Find times for a group meeting “Sync” tomorrow from 14:00 to 17:00',
    'Find times for a group meeting tomorrow from 14:00 to 17:00 for 30 minutes',
    'Подбери время для групповой встречи завтра 14:00–17:00 на 30 минут с 6 коллегами',
    'Подбери время для групповой встречи «Синк» завтра 14:00–17:00 на 30 минут, не отправляй приглашение',
    'Подбери время для групповой встречи «Синк» завтра 14:00–17:00 на 30 минут, потом создай задачу',
    'Подбери время для групповой встречи «Синк» завтра 14:00–17:00 на 30 минут с 4 гостями',
    'Топтық кездесуге уақыт ұсын, төрт адам «Expo sync» ертең 14:00-ден 17:00-ге дейін 30 минут',
  ]) {
    const intent = groupCalendarAvailabilityIntent(request);
    assert.ok(intent, request);
    assert.equal(missingGroupGuestCountWindow(intent, receivedAt, almaty), null, request);
  }
});
