import assert from 'node:assert/strict';
import { test } from 'node:test';
import { hasSupportedMeetingTime, type MeetingTimeEvidenceInput } from '../src/meeting-time-evidence.js';

const base = { timezone: 'Asia/Almaty', now: '2026-11-18T09:00:25Z' };
const at = (clock: string, date = '2026-11-19') => `${date}T${clock}:00+05:00`;
function current(text: string, clock: string, quote = text, extra: Partial<MeetingTimeEvidenceInput> = {}): boolean {
  return hasSupportedMeetingTime({ ...base, scheduledAt: at(clock), currentText: text, evidence: { source: 'current', quote }, ...extra });
}

test('recognizes bounded numeric and spoken clocks across English, Russian, Kazakh and mixed speech', () => {
  const examples = [
    ['Add a call tomorrow at 15:45.', '15:45'],
    ['Book it at 6.', '06:00'],
    ['Book it at6.', '06:00'],
    ['Book it at 6 pm.', '18:00'],
    ['Book it at 12 a.m.', '00:00'],
    ['Book it at 12 p.m.', '12:00'],
    ['Tomorrow evening at six.', '18:00'],
    ['Tomorrow at six thirty in the evening.', '18:30'],
    ['Tomorrow at half past six pm.', '18:30'],
    ['Tomorrow at quarter to six pm.', '17:45'],
    ['Завтра в 18:30.', '18:30'],
    ['Завтра в6 вечера.', '18:00'],
    ['Завтра в шесть вечера.', '18:00'],
    ['Завтра в пятнадцать тридцать.', '15:30'],
    ['Завтра в двенадцать ночи.', '00:00'],
    ['Ертең сағат алты.', '06:00'],
    ['Ертең сағат6-да.', '06:00'],
    ['Ертең кешкі алтыда.', '18:00'],
    ['Ертең сағат он бес отыз.', '15:30'],
    ['Ертең 6-да.', '06:00'],
    ['Ертең 15:00-ге қос.', '15:00'],
    ['Ертең call 18:30-да.', '18:30'],
    ['Ертең сағат алты жарым.', '06:30'],
    ['Ертең call в шесть вечера.', '18:00'],
    ['Add it at noon.', '12:00'],
    ['В полдень.', '12:00'],
    ['Tomorrow at midnight.', '00:00'],
    ['Ертең түн ортасында.', '00:00'],
  ];
  for (const [text, clock] of examples) {
    assert.ok(text && clock);
    assert.equal(current(text, clock), true, text);
  }
});

test('a date, identifier, or mismatched clock never authorizes an inferred scheduled time', () => {
  for (const text of [
    'Schedule a meeting called QA18 on 2026-11-19.',
    'Создай встречу завтра.',
    'Ертең кездесу қос.',
    'Add QA15 tomorrow.',
    'Create the call on November 19.',
  ]) {
    assert.equal(current(text, '00:00'), false, text);
    assert.equal(current(text, '13:00'), false, text);
  }
  assert.equal(current('Add meeting QA15:00 tomorrow.', '15:00', '15:00'), false);
  assert.equal(current('Add meeting id-at 6 tomorrow.', '06:00', 'at 6'), false);
  assert.equal(current('Use 2026-11-19T15:00:00Z as the identifier.', '15:00', '15:00'), false);
  assert.equal(current('Add a meeting titled atone tomorrow.', '01:00'), false);
  assert.equal(current('At six pm.', '06:00'), false);
  assert.equal(current('Evening at six.', '06:00'), false);
  assert.equal(current('В шесть вечера.', '06:00'), false);
  assert.equal(current('Кешкі алтыда.', '06:00'), false);
  assert.equal(current('Tomorrow at six pm.', '06:00', 'at six'), false);
  assert.equal(current('Завтра в шесть вечера.', '06:00', 'в шесть'), false);
  assert.equal(current('Ертең кешкі алтыда.', '06:00', 'алтыда'), false);
  assert.equal(current('Tomorrow at six thirty.', '06:00', 'at six'), false);
  assert.equal(current('Tomorrow at 15:00.', '15:00', '15:00'), true);
  assert.equal(current('Tomorrow at six pm.', '18:00', 'six pm'), true);
  assert.equal(current('Ертең 15:00-ге қос.', '15:00', '15:00-ге'), true);
  assert.equal(current('Ертең 15:00-ге қос.', '15:00', '15:00'), true);
  assert.equal(current('Ертең call 18:30-да.', '18:30', '18:30'), true);
  assert.equal(current('Ертең QA15:00-ге қос.', '15:00', '15:00'), false);
  assert.equal(current('Ертең QA-15:00-ге қос.', '15:00', '15:00-ге'), false);
  assert.equal(current('Ертең 15:00-invalid қос.', '15:00', '15:00'), false);
  assert.equal(current('Tomorrow at 15:45.', '15:00'), false);
  assert.equal(current('Tomorrow at 6:75.', '06:00'), false);
  assert.equal(current('Tomorrow at 25:00.', '01:00'), false);
});

test('requires exact source text and rejects common quoted or labelled example data', () => {
  assert.equal(current('Tomorrow at 15:00.', '15:00', 'at 16:00'), false);
  assert.equal(current('Tomorrow at 15:00.', '15:00', ''), false);
  for (const text of [
    'Add a meeting titled "At 15:00" tomorrow.',
    'Add a meeting titled «at six pm» tomorrow.',
    'The example says `at 15:00`. Create a meeting tomorrow.',
    'Example: at 15:00',
    'Цитата: в шесть вечера',
    'Мысалы: сағат алты',
  ]) assert.equal(current(text, text.includes('six') || text.includes('шесть') ? '18:00' : text.includes('алты') ? '06:00' : '15:00'), false, text);
  assert.equal(current('Add a meeting titled "QA test" tomorrow at 15:00.', '15:00', 'at 15:00'), true);
  assert.equal(hasSupportedMeetingTime({ ...base, scheduledAt: at('15:00'), currentText: 'At 15:00.' }), false);
});

test('calendar days adjacent to English, Russian or Kazakh month names cannot supply a clock', () => {
  for (const [text, clock] of [
    ['Добавь встречу к20ноября', '20:00'],
    ['Добавь встречу к 20 ноября', '20:00'],
    ['Добавь встречу к двадцати ноября', '20:00'],
    ['Добавь встречу к двадцатому ноября', '20:00'],
    ['Добавь встречу к двадцать ноября', '20:00'],
    ['Schedule a meeting at 6 November', '06:00'],
    ['Schedule a meeting at six November', '06:00'],
    ['Schedule a meeting at 6th November', '06:00'],
    ['Schedule a meeting at sixth November', '06:00'],
    ['Schedule a meeting at May 6', '06:00'],
    ['Кездесуді сағат алты қарашада қос', '06:00'],
    ['Кездесуді сағат 6 қарашада қос', '06:00'],
    ['Кездесуді 6-да қарашаға қос', '06:00'],
    ['Добавь встречу к20.11', '20:00'],
    ['Добавь встречу к 20.11.2026', '20:00'],
    ['Schedule a meeting at6/11', '06:00'],
    ['Schedule a meeting at 6/11/2026', '06:00'],
    ['Schedule a meeting at 6.30', '06:00'],
  ]) {
    assert.ok(text && clock);
    assert.equal(current(text, clock), false, text);
  }
  assert.equal(current('Добавь встречу к 20 ноября', '20:00', 'к 20'), false);
  assert.equal(current('Schedule a meeting at six November', '06:00', 'at six'), false);
  assert.equal(current('20 November at20:00', '20:00'), true);
  assert.equal(current('20 ноября в 20:00', '20:00'), true);
  assert.equal(current('20 қарашада 20:00-ге қос', '20:00'), true);
  assert.equal(current('Schedule on November 6 at 18:30.', '18:30'), true);
  assert.equal(current('Schedule at 06:00 November 6.', '06:00'), true);
  assert.equal(current('Schedule on 6/11 at 18:30.', '18:30'), true);
  assert.equal(current('Добавь 20.11 в20:00.', '20:00'), true);
});

test('Russian half-next-hour ordinals and quarter-to clocks retain their completed hour and daypart', () => {
  for (const [text, clock] of [
    ['Завтра в половине третьего дня.', '14:30'],
    ['Завтра полтретьего.', '02:30'],
    ['Завтра пол-третьего дня.', '14:30'],
    ['Завтра половина третьего дня.', '14:30'],
    ['Завтра в половину третьего дня.', '14:30'],
    ['Завтра в половине седьмого вечера.', '18:30'],
    ['Завтра в половине седьмого утра.', '06:30'],
    ['Завтра в половине первого дня.', '12:30'],
    ['Завтра в половине первого утра.', '00:30'],
    ['Завтра полпервого ночи.', '00:30'],
    ['Завтра полдвенадцатого утра.', '11:30'],
    ['Завтра полдвенадцатого дня.', '11:30'],
    ['Завтра полдвенадцатого ночи.', '23:30'],
    ['Завтра без четверти 3 дня.', '14:45'],
    ['Завтра без четверти три дня.', '14:45'],
    ['Завтра без четверти семь вечера.', '18:45'],
    ['Завтра без четверти 1 дня.', '12:45'],
    ['Завтра без четверти двенадцать дня.', '11:45'],
    ['Завтра без четверти двенадцать ночи.', '23:45'],
    ['Завтра без четверти час ночи.', '00:45'],
  ]) {
    assert.ok(text && clock);
    assert.equal(current(text, clock), true, text);
  }
  assert.equal(current('Завтра в половине третьего дня.', '02:30', 'в половине третьего'), false);
  assert.equal(current('Завтра полтретьего дня.', '02:30', 'полтретьего'), false);
  assert.equal(current('Завтра без четверти три дня.', '02:45', 'без четверти три'), false);
  assert.equal(current('Завтра в половине седьмого ночи.', '06:30'), false);
  assert.equal(current('Evening at 13.', '13:00'), false);
  assert.equal(current('At six at night.', '06:00', 'At six'), false);
  assert.equal(current('Добавь встречу в половине третьего ноября.', '02:30'), false);
  assert.equal(current('Добавь встречу полтретьего ноября.', '02:30'), false);
  assert.equal(current('Добавь встречу без четверти три ноября.', '02:45'), false);
});

test('a bare hour is only accepted as an entire answer linked to an earlier request', () => {
  assert.equal(current('6', '06:00'), false);
  assert.equal(current('6', '06:00', '6', { earlierText: 'Add a meeting tomorrow.' }), true);
  assert.equal(current('six', '06:00', 'six', { earlierText: 'Add a meeting tomorrow.' }), true);
  assert.equal(current('6 pm', '18:00', '6 pm', { earlierText: 'Add a meeting tomorrow.' }), true);
  assert.equal(current('Create QA 6 tomorrow', '06:00', '6', { earlierText: 'Old request.' }), false);
  assert.equal(current('19', '19:00', '19', { earlierText: '' }), false);
});

test('earlier clock belongs only to a short linked answer and cannot override a new current request', () => {
  const input: MeetingTimeEvidenceInput = {
    ...base, scheduledAt: at('15:00'), earlierText: 'Add a meeting at 15:00.', earlierReceivedAt: '2026-11-18T08:00:00Z',
    currentText: 'Tomorrow.', evidence: { source: 'earlier', quote: 'at 15:00' },
  };
  assert.equal(hasSupportedMeetingTime(input), true);
  assert.equal(hasSupportedMeetingTime({ ...input, currentText: '2026-11-19' }), true);
  assert.equal(hasSupportedMeetingTime({ ...input, currentText: 'Add a new meeting tomorrow.' }), false);
  assert.equal(hasSupportedMeetingTime({ ...input, currentText: 'Создай другую встречу завтра.' }), false);
  assert.equal(hasSupportedMeetingTime({ ...input, currentText: 'Ертең кездесу қос.' }), false);
  assert.equal(hasSupportedMeetingTime({ ...input, currentText: 'Tomorrow at 18:00.' }), false);
  assert.equal(hasSupportedMeetingTime({ ...input, earlierText: undefined }), false);
  assert.equal(hasSupportedMeetingTime({ ...input, currentText: undefined }), false);
});

test('relative hours use the selected source instant, enforce duration and reject forwarded relative clocks', () => {
  for (const text of ['In two hours.', 'Через два часа.', 'Екі сағаттан кейін.']) {
    assert.equal(current(text, '16:00', text, { scheduledAt: at('16:00', '2026-11-18') }), true, text);
    assert.equal(current(text, '16:00'), false, 'relative time must match the date too');
  }
  assert.equal(current('In half an hour.', '14:30', undefined, { scheduledAt: at('14:30', '2026-11-18') }), true);
  assert.equal(current('Через полчаса.', '14:30', undefined, { scheduledAt: at('14:30', '2026-11-18') }), true);
  assert.equal(current('Через два дня.', '16:00', undefined, { scheduledAt: at('16:00', '2026-11-18') }), false);
  assert.equal(current('In zero hours.', '14:00', undefined, { scheduledAt: at('14:00', '2026-11-18') }), false);
  const earlier: MeetingTimeEvidenceInput = {
    ...base, scheduledAt: at('15:00', '2026-11-18'), currentText: 'Yes.', earlierText: 'In two hours.',
    earlierReceivedAt: '2026-11-18T08:00:00Z', evidence: { source: 'earlier', quote: 'In two hours' },
  };
  assert.equal(hasSupportedMeetingTime(earlier), true);
  assert.equal(hasSupportedMeetingTime({ ...earlier, earlierReceivedAt: undefined }), false);
  assert.equal(hasSupportedMeetingTime({ ...earlier, scheduledAt: at('16:00', '2026-11-18') }), false);
  assert.equal(hasSupportedMeetingTime({ ...base, scheduledAt: at('16:00', '2026-11-18'), forwardedText: 'In two hours.', evidence: { source: 'forwarded', quote: 'In two hours' } }), false);
});

test('only an explicitly referenced real USER history turn may provide a previous clock', () => {
  const conversation = [
    { role: 'assistant' as const, text: 'I suggest at 15:00.', receivedAt: '2026-11-17T08:00:00Z' },
    { role: 'user' as const, text: 'Book yesterday at 18:30.', receivedAt: '2026-11-17T08:01:00Z' },
  ];
  const input: MeetingTimeEvidenceInput = {
    ...base, scheduledAt: at('18:30'), conversation, currentText: 'Add another tomorrow at the same time.',
    evidence: { source: 'user-history', quote: 'at 18:30', historyIndex: 1, referenceQuote: 'at the same time' },
  };
  assert.equal(hasSupportedMeetingTime(input), true);
  assert.equal(hasSupportedMeetingTime({ ...input, currentText: 'Добавь завтра в то же время.', evidence: { ...input.evidence!, referenceQuote: 'в то же время' } }), true);
  assert.equal(hasSupportedMeetingTime({ ...input, currentText: 'Ертең сол уақытта қос.', evidence: { ...input.evidence!, referenceQuote: 'сол уақытта' } }), true);
  assert.equal(hasSupportedMeetingTime({ ...input, currentText: 'Add another tomorrow.' }), false);
  assert.equal(hasSupportedMeetingTime({ ...input, currentText: 'Example: at the same time' }), false);
  assert.equal(hasSupportedMeetingTime({ ...input, currentText: 'Add another tomorrow. Title: "at the same time"' }), false);
  assert.equal(hasSupportedMeetingTime({ ...input, evidence: { ...input.evidence!, referenceQuote: 'tomorrow' } }), false);
  assert.equal(hasSupportedMeetingTime({ ...input, evidence: { source: 'user-history', quote: 'at 15:00', historyIndex: 0, referenceQuote: 'at the same time' } }), false);
  assert.equal(hasSupportedMeetingTime({ ...input, evidence: { ...input.evidence!, historyIndex: -1 } }), false);
  assert.equal(hasSupportedMeetingTime({ ...input, evidence: { ...input.evidence!, historyIndex: 12 } }), false);
  assert.equal(hasSupportedMeetingTime({ ...input, evidence: { ...input.evidence!, historyIndex: 1.5 } }), false);
  assert.equal(hasSupportedMeetingTime({ ...input, conversation: undefined }), false);
  assert.equal(hasSupportedMeetingTime({ ...input, currentText: 'At the same time, but tomorrow at 20:00.', evidence: { ...input.evidence!, referenceQuote: 'At the same time' } }), false);
});

test('forwarded absolute clocks need the independently supplied source and metadata stays source scoped', () => {
  const input: MeetingTimeEvidenceInput = { ...base, scheduledAt: at('15:00'), forwardedText: 'Team meeting on 19 November at 15:00.', evidence: { source: 'forwarded', quote: 'at 15:00' } };
  assert.equal(hasSupportedMeetingTime(input), true);
  assert.equal(hasSupportedMeetingTime({ ...input, forwardedText: undefined }), false);
  assert.equal(hasSupportedMeetingTime({ ...input, evidence: { ...input.evidence!, historyIndex: 0 } }), false);
  assert.equal(current('at 15:00', '15:00', 'at 15:00', { evidence: { source: 'earlier', quote: 'at 15:00' } }), false);
});

test('invalid time, timezone, and unsupported runtime evidence fail closed without throwing', () => {
  assert.equal(current('At 15:00.', '15:00', undefined, { scheduledAt: null }), false);
  assert.equal(current('At 15:00.', '15:00', undefined, { scheduledAt: '2026-11-19' }), false);
  assert.equal(current('At 15:00.', '15:00', undefined, { scheduledAt: 'garbage' }), false);
  assert.equal(current('At 15:00.', '15:00', undefined, { scheduledAt: '2026-11-19T15:00:37+05:00' }), false);
  assert.equal(current('At 15:00.', '15:00', undefined, { timezone: 'Unknown/Timezone' }), false);
  assert.equal(current('At 15:00.', '15:00', undefined, { evidence: { source: 'assistant' as 'current', quote: 'At 15:00.' } }), false);
  assert.equal(current('At 15:00.', '15:00', undefined, { evidence: { source: 'current', quote: 'At 15:00.', referenceQuote: 'same time' } }), false);
  assert.equal(current('After lunch.', '13:00'), false);
});

test('“that time” names the most recent clock the author stated, in English, Russian and Kazakh', () => {
  const conversation = [
    { role: 'user' as const, text: 'Room 304 on 19 November at 14:00.', receivedAt: '2026-11-18T08:50:00Z' },
    { role: 'assistant' as const, text: '[Reply delivered]', receivedAt: '2026-11-18T08:50:00Z' },
    { role: 'user' as const, text: '14:00', receivedAt: '2026-11-18T08:55:00Z' },
    { role: 'assistant' as const, text: '[Reply delivered]', receivedAt: '2026-11-18T08:55:00Z' },
  ];
  const input: MeetingTimeEvidenceInput = {
    ...base, scheduledAt: at('14:00'), conversation, currentText: 'add it to exactly that time please',
    evidence: { source: 'user-history', quote: '14:00', historyIndex: 2, referenceQuote: 'to exactly that time' },
  };
  assert.equal(hasSupportedMeetingTime(input), true);
  for (const [text, reference] of [['Поставь на это время.', 'на это время'], ['Добавь на то же время.', 'на то же время'],
    ['Сол уақытқа қос.', 'Сол уақытқа'], ['Book it for that same time.', 'for that same time']]) {
    assert.equal(hasSupportedMeetingTime({ ...input, currentText: text, evidence: { ...input.evidence!, referenceQuote: reference } }), true, text);
  }
  // An older clock is not “that time” once the author has stated a newer one.
  const moved = [...conversation, { role: 'user' as const, text: 'No, better at 16:00.', receivedAt: '2026-11-18T08:58:00Z' }];
  assert.equal(hasSupportedMeetingTime({ ...input, conversation: moved }), false);
  assert.equal(hasSupportedMeetingTime({ ...input, conversation: moved, scheduledAt: at('16:00'),
    evidence: { ...input.evidence!, quote: '16:00', historyIndex: 4 } }), true);
});

test('a follow-up keeps the clock of the author’s unfinished request only inside the active exchange', () => {
  const asked = '2026-11-18T08:58:00Z';
  const conversation = [
    { role: 'user' as const, text: '19 ноября в 14:00 304 кабинет электроника группа до нас', receivedAt: asked },
    { role: 'assistant' as const, text: '[Reply delivered]', receivedAt: asked },
  ];
  const input: MeetingTimeEvidenceInput = {
    ...base, scheduledAt: at('14:00'), conversation, lastWriteRequestAt: Number.NEGATIVE_INFINITY,
    currentText: 'добавь в расписание с номером кабинета чтобы я у другой группы взял инфу какие вопросы придут на файнал',
    evidence: { source: 'continued', quote: '14:00', historyIndex: 0 },
  };
  assert.equal(hasSupportedMeetingTime(input), true);
  // Written since (or unknown), too old, a clock of its own, an assistant turn, a newer stated time or another clock: no.
  assert.equal(hasSupportedMeetingTime({ ...input, lastWriteRequestAt: undefined }), false);
  assert.equal(hasSupportedMeetingTime({ ...input, lastWriteRequestAt: Date.parse(asked) }), false);
  assert.equal(hasSupportedMeetingTime({ ...input, now: '2026-11-18T09:58:01Z' }), false);
  assert.equal(hasSupportedMeetingTime({ ...input, currentText: 'добавь в расписание на 15:00' }), false);
  assert.equal(hasSupportedMeetingTime({ ...input, evidence: { ...input.evidence!, historyIndex: 1 } }), false);
  assert.equal(hasSupportedMeetingTime({ ...input, evidence: { ...input.evidence!, referenceQuote: 'that time' } }), false);
  assert.equal(hasSupportedMeetingTime({ ...input, scheduledAt: at('15:00') }), false);
  assert.equal(hasSupportedMeetingTime({ ...input, conversation: [...conversation,
    { role: 'user', text: 'лучше в 16:00', receivedAt: '2026-11-18T08:59:00Z' }] }), false);
});
