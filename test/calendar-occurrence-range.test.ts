import { deepEqual, equal } from 'node:assert/strict';
import { test } from 'node:test';
import { parseCalendarOccurrenceCancellation } from '../src/calendar-cancellation.js';

const now = '2026-11-25T21:30:00Z';
const timezone = 'Asia/Almaty';

test('explicit occurrence ranges carry both local dates and the exact title', () => {
  for (const text of [
    'Cancel the occurrences "Weekly QA" from 2026-11-26 through 2026-12-26',
    'Отмени повторы «Weekly QA» с 2026-11-26 по 2026-12-26',
    '«Weekly QA» кездесуінің 2026-11-26 мен 2026-12-26 аралығындағы қайталануларын болдырма',
  ]) {
    deepEqual(parseCalendarOccurrenceCancellation(text, now, timezone), {
      title: 'Weekly QA', localDay: '2026-11-26', lastDay: '2026-12-26',
    });
  }
});

test('recognized ranges require two valid ordered dates within 31 local days', () => {
  for (const bounds of [
    'from 2026-11-25 through 2026-12-01',
    'from 2026-11-26 through 2026-12-27',
    'from 2026-11-26 through 2026-11-31',
    'from 2026-12-08 through 2026-12-02',
    'on 2026-11-26',
    'from 2026-11-26',
    'from 2026-11-26 through',
    'beginning tomorrow',
    'from 2026-11-26 through 2026-11-27 and add a reminder',
  ]) {
    equal(parseCalendarOccurrenceCancellation(`Cancel the occurrences "Weekly QA" ${bounds}`, now, timezone), 'unclear');
  }
  equal(parseCalendarOccurrenceCancellation(
    '«Weekly QA» кездесуінің 2026-11-26 мен 2026-11-27 аралығындағы қайталануларын болдырма; содан кейін басқа кездесу аш',
    now, timezone), 'unclear');
});

test('stable voice can omit quotes when the title phrase is unambiguous', () => {
  const text = 'Отмени все повторы Weekly QA с 2026-11-26 по 2026-12-03';
  equal(parseCalendarOccurrenceCancellation(text, now, timezone), 'unclear');
  deepEqual(parseCalendarOccurrenceCancellation(text, now, timezone, true), {
    title: 'Weekly QA', localDay: '2026-11-26', lastDay: '2026-12-03',
  });
  for (const compound of [
    'Отмени повторы Weekly QA потом убери встречу с 2026-11-26 по 2026-12-03',
    'Cancel occurrences Weekly QA and send a reminder from 2026-11-26 through 2026-12-03',
    'Cancel occurrences Weekly QA from 2026-11-26 through 2026-12-03; add lunch',
    'Cancel occurrences Weekly QA\u2028from 2026-11-26 through 2026-12-03',
  ]) {
    equal(parseCalendarOccurrenceCancellation(compound, now, timezone, true), 'unclear');
  }
});

test('occurrence ranges preserve single-date output and leave broad commands to the existing parser', () => {
  deepEqual(parseCalendarOccurrenceCancellation('Cancel the occurrence "Weekly QA" tomorrow', now, timezone), {
    title: 'Weekly QA', localDay: '2026-11-27',
  });
  deepEqual(parseCalendarOccurrenceCancellation('Cancel the occurrence "қайталануларын болдырма" tomorrow', now, timezone), {
    title: 'қайталануларын болдырма', localDay: '2026-11-27',
  });
  equal(parseCalendarOccurrenceCancellation('Cancel all meetings from 2026-11-26 through 2026-12-03', now, timezone), null);
  equal(parseCalendarOccurrenceCancellation('Cancel all meetings "қайталануларын болдырма" from 2026-11-26 through 2026-12-03',
    now, timezone), null);
  equal(parseCalendarOccurrenceCancellation('Убери все дейли митинги нархоз инкубатор', now, timezone), null);
});
